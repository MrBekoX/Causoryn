package p
class Builder {
  fun a(): Builder = this
  fun b(): Builder = this
}
fun run() { Builder().a().b() }
