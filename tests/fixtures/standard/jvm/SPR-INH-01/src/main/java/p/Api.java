package p;
import org.springframework.web.bind.annotation.*;

@RequestMapping("/api")
public interface Api {
  @GetMapping("/x") String x();
}
