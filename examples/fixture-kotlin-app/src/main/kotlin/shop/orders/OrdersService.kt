package shop.orders

class OrdersService(private val store: OrderStore) {
    fun create(item: String): String {
        validate(item)
        return store.save(item)
    }

    fun list(): List<String> = store.all()

    private fun validate(item: String) {
        require(item.isNotBlank()) { "item is required" }
        if (item.length > 80) {
            throw IllegalArgumentException("item is too long")
        }
    }
}
