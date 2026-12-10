from functools import singledispatch

@singledispatch
def render(value):
    return "generic"

@render.register(int)
def _render_int(value):
    return "int"

def run():
    render(1)
