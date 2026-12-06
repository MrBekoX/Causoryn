import abc
from typing import Generic, Protocol, TypeVar

T = TypeVar("T")


class Base:
    pass


class Repo(Base, Generic[T]):
    pass


class Shape(abc.ABC):
    pass


class Closeable(Protocol):
    def close(self):
        ...


class Resource(Closeable, metaclass=abc.ABCMeta):
    pass


class AppError(Exception):
    pass


class Plain(object):
    pass
