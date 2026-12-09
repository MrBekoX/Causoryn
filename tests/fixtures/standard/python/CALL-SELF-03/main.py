class Base:
    def helper(self):
        return 1

class Child(Base):
    def go(self):
        return self.helper()

def drive():
    Child().go()
