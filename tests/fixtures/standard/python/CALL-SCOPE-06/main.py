import contextlib

def session():
    return "module"

def make():
    def mine():
        return "ctx"
    return mine

@contextlib.contextmanager
def opened():
    yield make()

def use():
    with opened() as session:
        session()

def drive():
    use()
