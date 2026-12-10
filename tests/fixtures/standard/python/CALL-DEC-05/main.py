import functools

def logged(fn):
    @functools.wraps(fn)
    def wrapper(self, *args, **kwargs):
        return fn(self, *args, **kwargs)
    return wrapper

class Service:
    @logged
    def step(self):
        return 1

    def go(self):
        return self.step()

def drive():
    Service().go()
