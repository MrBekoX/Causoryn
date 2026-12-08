package p;
import java.util.List;
import java.util.Map;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

public abstract class Base<T> {
  @GetMapping("/a")
  public List<T> a(@RequestParam Map<String, String> query) { return null; }

  @PostMapping("/b")
  public ResponseEntity<T> b(@RequestBody T body) { return null; }

  @GetMapping("/c")
  public List<T> c(@RequestParam List<Long> ids) { return null; }

  @GetMapping("/d")
  public String d(java.util.Optional<String> q) { return ""; }

  @GetMapping("/e")
  public String e(java.util.Map.Entry<String, String> q) { return ""; }
}
