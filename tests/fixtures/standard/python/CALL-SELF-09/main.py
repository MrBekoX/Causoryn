class Proxy:
    def __getattr__(self, name):
        def dynamic():
            return name
        return dynamic

    def real(self):
        return 1

    def go(self):
        return self.real()

def drive():
    Proxy().go()
