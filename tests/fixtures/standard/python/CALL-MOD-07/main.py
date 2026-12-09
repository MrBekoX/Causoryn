import sys

if sys.platform.startswith("linux"):
    def open_path():
        return "linux"
else:
    def open_path():
        return "other"

def work():
    return open_path()

def drive():
    work()
