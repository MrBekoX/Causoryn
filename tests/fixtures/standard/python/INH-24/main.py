class Meta(type):
    pass

class Base:
    pass

class C(Base, metaclass=Meta):
    pass

class Err(Exception):
    pass
