class A:
    def __init__(self):
        self.a = 1

class B(A):
    def __init__(self):
        super().__init__()

class C(A):
    def __init__(self):
        super().__init__()

class D(B, C):
    def __init__(self):
        super().__init__()

def drive():
    D()
