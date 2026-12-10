package p
class Repo {
  fun save() {}
}
class Svc(val repo: Repo) {
  fun go() { repo.save() }
}
