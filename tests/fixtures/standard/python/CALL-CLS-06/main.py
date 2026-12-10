class Outer:
    class Inner:
        @staticmethod
        def make():
            return 1

def run():
    Outer.Inner.make()
