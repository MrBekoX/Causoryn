"""Golden fixture of the cyclomatic complexity metric (WP9c): one function per
decision-point row of the spec. The expected integer sits on the line of each
definition's last comment; tests/python-worker-complexity.test.ts pins it."""
from abc import abstractmethod


def plain():
    return 1


def branches(a, b):
    if a:
        return 1
    elif b:
        return 2
    else:
        return 3


def ternary(a):
    return 1 if a else 2


def loops(items):
    for item in items:
        pass
    else:
        pass
    while items:
        break
    return None


async def async_loops(source):
    async for item in source:
        pass
    return [x async for x in source]


def comprehensions(rows):
    a = [r for r in rows if r if r > 0]
    b = {x for row in rows for x in row}
    c = {k: v for k, v in rows}
    d = (x for x in rows)
    return a, b, c, d


def matches(command):
    match command:
        case "start":
            return 1
        case "stop" if command:
            return 2
        case [first, *rest]:
            return 3
        case _:
            return 0


def wildcard_guard(command):
    match command:
        case _ if command:
            return 1
        case other:
            return 2


def handlers():
    try:
        x = 1
    except ValueError:
        x = 2
    except (TypeError, KeyError):
        x = 3
    else:
        x = 4
    finally:
        x = 5
    return x


def booleans(a, b, c, d):
    x = a and b and c
    y = a or b
    z = (a and b) or (c and d)
    return x, y, z


def not_counted(a, items):
    assert a
    with a as handle:
        pass
    try:
        pass
    finally:
        pass
    size = (count := 1) < a < 3
    key = lambda value: value
    return size, key, handle


class Service:
    def run(self, a, b):
        if a and b:
            return 1
        return 0

    @property
    def value(self):
        return 1 if self._v else 0

    @value.setter
    def value(self, v):
        if v:
            self._v = v

    @abstractmethod
    def abstract_stub(self):
        ...

    def doc_only(self):
        """Only a docstring."""

    def pass_only(self):
        pass


def redefined(a):
    if a:
        return 1
    return 0


def redefined(a):
    return 1 if a else 2


def outer(flag):
    def inner(x):
        if x and flag:
            return 1
        return 0

    key = lambda v: v if flag else 0
    if flag:
        return inner(1)
    return key(2)


def factory(flag):
    class Local:
        scale = 1 if flag else 2

        def method(self, a):
            if a:
                return 1
            return 0

    return Local() if flag else None


def decorated_nested(flag):
    @decorate(1 if flag else 2)
    def inner(x=2 if flag else 3):
        return x if flag else 0

    return inner


def conditional_def(flag):
    if flag:
        def hidden(x):
            return 1 if x else 2
        return hidden(1)
    return 0
