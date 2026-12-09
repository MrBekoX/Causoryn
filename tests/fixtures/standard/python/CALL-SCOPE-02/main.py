def parse():
    return "module"

def make_parser():
    def mine():
        return "local"
    return mine

def run():
    parse = make_parser()
    parse()
