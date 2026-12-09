def parse():
    return "module"

def load():
    from other import parse
    return parse()

def drive():
    load()
