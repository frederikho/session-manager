Set shell = CreateObject("WScript.Shell")
shell.Run "C:\WINDOWS\System32\wsl.exe -d Ubuntu --exec sleep infinity", 0, False
