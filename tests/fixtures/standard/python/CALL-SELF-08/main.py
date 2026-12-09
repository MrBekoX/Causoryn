class Service:
    @classmethod
    def make(cls):
        return cls.build()

    @classmethod
    def build(cls):
        return 1

def drive():
    Service.make()
