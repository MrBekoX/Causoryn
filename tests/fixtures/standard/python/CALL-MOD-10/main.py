try:
    from accel import encode
except ImportError:
    def encode(x):
        return "py"

def work():
    return encode(1)

def drive():
    work()
