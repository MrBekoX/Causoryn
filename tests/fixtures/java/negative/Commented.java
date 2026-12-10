package demo;

// import org.junit.jupiter.api.Test;
// class Hidden { @Test void ghost() { helper(); } }
/*
 * @RestController
 * class Block { @GetMapping("/block") void m() { other(); } }
 */
public class Commented {
    String text = "class Fake { @Test void notReal() { call(); } }";
    String block = """
        import org.junit.jupiter.api.Test;
        @RestController
        class InText {
            @GetMapping("/in-text")
            @Test
            void inText() { somewhere(); }
            int x = a > 0 && b > 1 ? 1 : 2;
        }
        """;
    char quote = '"';

    void real() {
        // call();
        /* other(); */
        String s = "real(); fake(); @Test";
    }
}
