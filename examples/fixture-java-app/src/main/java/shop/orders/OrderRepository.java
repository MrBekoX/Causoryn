package shop.orders;

import java.util.ArrayList;
import java.util.List;

public class OrderRepository implements OrderStore {
    private final List<String> items = new ArrayList<>();

    @Override
    public String save(String item) {
        items.add(item);
        return item;
    }

    @Override
    public List<String> all() {
        return items;
    }
}
