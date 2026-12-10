import sys

def open_path():
    return "generic"

if sys.platform.startswith("linux"):
    def open_path():
        return "linux"

def work():
    return open_path()

def drive():
    work()
