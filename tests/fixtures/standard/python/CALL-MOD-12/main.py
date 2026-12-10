from typing import overload

@overload
def conv(x: int) -> int: ...
@overload
def conv(x: str) -> str: ...
def conv(x):
    return x

def drive():
    conv(1)
    conv("a")
