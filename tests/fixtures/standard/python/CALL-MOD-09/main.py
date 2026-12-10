def encode(x):
    return "py"

try:
    from accel import encode
except ImportError:
    pass

def work():
    return encode(1)

def drive():
    work()
