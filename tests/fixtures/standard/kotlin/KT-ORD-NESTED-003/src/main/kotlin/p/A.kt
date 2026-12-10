package p
class Repo {
  fun save() {}
}
class Svc {
  fun a(r: Repo) { r.save() }
}
