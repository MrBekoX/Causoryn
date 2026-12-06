package shop.orders

class OrderRepository : OrderStore {
    private val items = mutableListOf<String>()

    override fun save(item: String): String {
        items.add(item)
        return item
    }

    override fun all(): List<String> = items
}
