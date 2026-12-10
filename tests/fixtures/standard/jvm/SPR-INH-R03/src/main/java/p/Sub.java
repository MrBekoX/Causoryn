package p;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/users")
public class Sub extends Base<String> {
  @Override public List<String> a(Map<String, String> query) { return null; }
  @Override public ResponseEntity<String> b(String body) { return null; }
  @Override public List<String> c(List<Long> ids) { return null; }
  @Override public String d(Optional<String> q) { return ""; }
  @Override public String e(Map.Entry<String, String> q) { return ""; }
}
