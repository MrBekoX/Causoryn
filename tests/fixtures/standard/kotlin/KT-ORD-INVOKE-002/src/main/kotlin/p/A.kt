package p
class Btn(val onClick: () -> Unit) {
  fun press() { onClick() }
}
