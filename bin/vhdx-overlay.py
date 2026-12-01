#!/usr/bin/env python3
"""Make a VHDX with a pending log readable without writing to it.

    vhdx-overlay.py <image.vhdx> <overlay.qcow2>

A VHDX that was not closed cleanly (WSL killed by a shutdown) carries a metadata
log that has to be replayed before it can be opened. QEMU refuses to do that
read-only, and 8.2 can loop forever searching a log that has wrapped around.

So the replay happens here, into a throwaway qcow2 overlay on top of the image:
the image is only ever read. Open the result with

    driver=vhdx,file.driver=qcow2,file.file.filename=<overlay.qcow2>

If the log is empty no overlay is created and the image can be opened directly.
Format reference: [MS-VHDX] sections 2.2 (headers) and 2.3 (log).
"""
import os
import struct
import subprocess
import sys
import tempfile

HEADER_OFFSETS = (64 * 1024, 128 * 1024)
SECTOR = 4096
NO_LOG = bytes(16)


def _crc_table():
    table = []
    for i in range(256):
        for _ in range(8):
            i = (i >> 1) ^ 0x82F63B78 if i & 1 else i >> 1
        table.append(i)
    return table


CRC_TABLE = _crc_table()


def crc32c(data):
    crc = 0xFFFFFFFF
    for byte in data:
        crc = CRC_TABLE[(crc ^ byte) & 0xFF] ^ (crc >> 8)
    return crc ^ 0xFFFFFFFF


def checksum_ok(block):
    """Headers and log entries both keep a CRC at offset 4, computed with it zeroed."""
    stored = struct.unpack_from('<I', block, 4)[0]
    return crc32c(block[:4] + bytes(4) + block[8:]) == stored


def read_headers(image):
    headers = []
    for offset in HEADER_OFFSETS:
        image.seek(offset)
        block = image.read(SECTOR)
        if block[:4] == b'head' and checksum_ok(block):
            headers.append((offset, block))
    if not headers:
        raise ValueError('not a VHDX image (no valid header)')
    return headers


def parse_entry(ring, position, guid):
    """The log entry starting at `position`, or None if there is no intact one."""
    head = ring[position:position + 64]
    if head[:4] != b'loge':
        return None
    _, _, length, tail, sequence, count, _, entry_guid, flushed, last = struct.unpack('<4sIIIQII16sQQ', head)
    half = len(ring) // 2
    if entry_guid != guid or not 0 < length <= half or length % SECTOR or tail % SECTOR or tail >= half:
        return None
    block = ring[position:position + length]
    if not checksum_ok(block):
        return None

    data_at = (64 + 32 * count + SECTOR - 1) // SECTOR * SECTOR
    writes = []
    for i in range(count):
        descriptor = block[64 + 32 * i:96 + 32 * i]
        signature, trailing, leading, offset, seq = struct.unpack('<4s4s8sQQ', descriptor)
        if seq != sequence:
            return None
        if signature == b'zero':
            writes.append((offset, struct.unpack('<Q', leading)[0], None))
            continue
        sector = block[data_at:data_at + SECTOR]
        data_at += SECTOR
        if signature != b'desc' or len(sector) != SECTOR or sector[:4] != b'data':
            return None
        if struct.unpack_from('<I', sector, 4)[0] != sequence >> 32:
            return None
        if struct.unpack_from('<I', sector, SECTOR - 4)[0] != sequence & 0xFFFFFFFF:
            return None
        # The data sector's own framing displaced 8 leading and 4 trailing bytes,
        # which the descriptor carries.
        writes.append((offset, SECTOR, leading + sector[8:-4] + trailing))
    return {'length': length, 'tail': tail, 'sequence': sequence,
            'flushed': flushed, 'last': last, 'writes': writes}


def active_sequence(log, guid):
    """Entries to replay, oldest first: the newest unbroken tail→head chain."""
    size = len(log)
    ring = log + log  # entries may wrap around the end
    entries = {}
    for position in range(0, size, SECTOR):
        entry = parse_entry(ring, position, guid)
        if entry:
            entries[position] = entry

    for head_at, head in sorted(entries.items(), key=lambda item: -item[1]['sequence']):
        chain, position = [], head['tail']
        while position in entries and len(chain) < len(entries):
            entry = entries[position]
            if chain and entry['sequence'] != chain[-1]['sequence'] + 1:
                break
            chain.append(entry)
            if position == head_at:
                return chain
            position = (position + entry['length']) % size
    raise ValueError('log is marked pending but holds no complete sequence')


def run(*command):
    done = subprocess.run(command, capture_output=True, text=True)
    # qemu-io reports a failed command on stdout; with -q success is silent.
    if done.returncode or (command[0] == 'qemu-io' and (done.stdout + done.stderr).strip()):
        raise RuntimeError(f'{command[0]} failed: {(done.stderr + done.stdout).strip()}')


def build_overlay(image_path, overlay_path):
    """Returns the number of replayed log entries; 0 means no overlay was needed."""
    with open(image_path, 'rb') as image:
        headers = read_headers(image)
        current = max((block for _, block in headers), key=lambda b: struct.unpack_from('<Q', b, 8)[0])
        guid = current[48:64]
        if guid == NO_LOG:
            return 0
        log_length, log_offset = struct.unpack_from('<IQ', current, 68)
        image.seek(log_offset)
        log = image.read(log_length)
        image_size = image.seek(0, os.SEEK_END)

    chain = active_sequence(log, guid)
    if chain[-1]['flushed'] > image_size:
        raise ValueError('image is shorter than its log says it must be (truncated?)')

    writes = [write for entry in chain for write in entry['writes']]
    # Opening the overlay without a log is what stops QEMU from replaying it again.
    for offset, block in headers:
        cleared = bytearray(block)
        cleared[48:64] = NO_LOG
        cleared[4:8] = bytes(4)
        struct.pack_into('<I', cleared, 4, crc32c(cleared))
        writes.append((offset, SECTOR, bytes(cleared)))

    size = max(image_size, chain[-1]['last'])
    try:
        run('qemu-img', 'create', '-q', '-f', 'qcow2', '-b', os.path.abspath(image_path),
            '-F', 'raw', overlay_path, str(size))
        with tempfile.TemporaryDirectory() as scratch:
            commands = []
            for index, (offset, length, data) in enumerate(writes):
                if data is None:
                    commands += ['-c', f'write -q -z {offset} {length}']
                    continue
                source = os.path.join(scratch, str(index))
                with open(source, 'wb') as handle:
                    handle.write(data)
                commands += ['-c', f'write -q -s {source} {offset} {length}']
            run('qemu-io', '-f', 'qcow2', *commands, overlay_path)
    except BaseException:
        if os.path.exists(overlay_path):
            os.remove(overlay_path)
        raise
    return len(chain)


def main(argv):
    if len(argv) != 3:
        print('usage: vhdx-overlay.py <image.vhdx> <overlay.qcow2>', file=sys.stderr)
        return 2
    try:
        replayed = build_overlay(argv[1], argv[2])
    except (OSError, ValueError, RuntimeError, struct.error) as error:
        print(f'{argv[1]}: {error}', file=sys.stderr)
        return 1
    if replayed:
        print(f'replayed {replayed} pending log entries into {argv[2]}')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
