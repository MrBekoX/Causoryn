package p;
import org.springframework.web.bind.annotation.*;

public interface Api {
  @GetMapping("/x") String x();
  @PostMapping("/y") String y();
}
