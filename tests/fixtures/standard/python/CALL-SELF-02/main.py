class Base:
    def run_job(self):
        return self.hook()

    def hook(self):
        raise NotImplementedError

class Child(Base):
    def hook(self):
        return "child"

def drive():
    Child().run_job()
