package p
interface Named {
  fun name(): String
}
fun <T : Named> show(t: T) { t.name() }
