import abc

class TestBase(abc.ABC):
    @abc.abstractmethod
    def make(self):
        ...

    def test_made(self):
        assert self.make()
