class Base:
    @staticmethod
    def make():
        return 1

class Sub(Base):
    pass

def run():
    Sub.make()
