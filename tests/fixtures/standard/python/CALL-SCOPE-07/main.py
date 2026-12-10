class Boom(Exception):
    def __call__(self):
        return "exc"

def error():
    return "module"

def use():
    try:
        raise Boom()
    except Boom as error:
        error()

def drive():
    use()
