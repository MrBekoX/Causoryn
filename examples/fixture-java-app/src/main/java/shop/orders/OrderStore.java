package shop.orders;

import java.util.List;

public interface OrderStore {
    String save(String item);

    List<String> all();
}
