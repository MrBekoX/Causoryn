def disabled(fn):
    def noop(*args, **kwargs):
        return None
    return noop

@disabled
def task():
    return 1

def run():
    task()
