package p
class Repo {
  fun save() {}
}
class Svc(private val repo: Repo) {
  fun a() { repo.save() }
}
