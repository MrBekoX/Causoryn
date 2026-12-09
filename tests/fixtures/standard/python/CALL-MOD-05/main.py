def helper():
    return "local"

from other import helper

def work():
    return helper()

def drive():
    work()
