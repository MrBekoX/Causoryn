package p;
import java.util.*;
import org.springframework.web.bind.annotation.*;

public interface Api {
  @GetMapping("/list") default String list(List<String> xs) { return ""; }
  @GetMapping("/date") default String date(java.util.Date d) { return ""; }
  @GetMapping("/mapw") default String mapw(java.util.Map<String, String> m) { return ""; }
}
