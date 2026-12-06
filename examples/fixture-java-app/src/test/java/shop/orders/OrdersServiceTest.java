package shop.orders;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class OrdersServiceTest {
    @Test
    void createStoresTheItem() {
        OrdersService service = new OrdersService(new OrderRepository());
        assertEquals("book", service.create("book"));
    }

    @Test
    void listReturnsWhatWasCreated() {
        OrdersService service = new OrdersService(new OrderRepository());
        service.create("pen");
        assertEquals(1, service.list().size());
    }
}
