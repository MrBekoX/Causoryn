class A:
    @staticmethod
    def make():
        return "old"

class B:
    @staticmethod
    def make():
        return "new"

A = B

def run():
    A.make()
