class Util:
    @staticmethod
    def sm():
        return 1

    @classmethod
    def cm(cls):
        return 2

def run():
    Util.sm()
    Util.cm()
