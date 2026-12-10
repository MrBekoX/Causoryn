package shop.orders

interface OrderStore {
    fun save(item: String): String

    fun all(): List<String>
}
