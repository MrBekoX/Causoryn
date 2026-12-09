from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from models import User

def greet(user: "User") -> str:
    return "hi"
