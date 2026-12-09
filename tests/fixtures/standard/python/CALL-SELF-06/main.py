class Util:
    @staticmethod
    def sm():
        return 1

    @classmethod
    def cm(cls):
        return 2

    def go(self):
        self.sm()
        self.cm()

def drive():
    Util().go()
