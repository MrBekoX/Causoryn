class Base:
    def go(self):
        return 1

class Child(Base):
    def go(self):
        return super().go() + 1

def drive():
    Child().go()
