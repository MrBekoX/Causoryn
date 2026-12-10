def handler():
    return "module"

def one():
    return 1

def fire(handlers):
    for handler in handlers:
        handler()

def drive():
    fire([one])
