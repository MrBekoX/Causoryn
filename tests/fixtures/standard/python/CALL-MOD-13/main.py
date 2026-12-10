from typing import TYPE_CHECKING

if TYPE_CHECKING:
    def helper() -> int: ...
else:
    def helper():
        return 1

def work():
    return helper()

def drive():
    work()
