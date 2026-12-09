class Repo:
    def save(self):
        return 1

class Service:
    @property
    def repo(self):
        return Repo()

    def go(self):
        return self.repo.save()

def drive():
    Service().go()
