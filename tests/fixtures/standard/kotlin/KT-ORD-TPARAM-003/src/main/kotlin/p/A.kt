package p
fun <T> T.tap(f: (T) -> Unit): T { f(this); return this }
class C {
  fun go() { 1.tap { } }
}
