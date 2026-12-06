package shop.orders;

import java.util.List;

public class OrdersService {
    private final OrderStore store;

    public OrdersService(OrderStore store) {
        this.store = store;
    }

    public String create(String item) {
        validate(item);
        return store.save(item);
    }

    public List<String> list() {
        return store.all();
    }

    private void validate(String item) {
        if (item == null || item.isBlank()) {
            throw new IllegalArgumentException("item is required");
        }
    }
}
