class A:
    def run_job(self):
        return self.hook()

    def hook(self):
        return "A"

class B(A):
    pass

class C(A):
    def hook(self):
        return "C"

class D(B, C):
    pass

def drive():
    D().run_job()
