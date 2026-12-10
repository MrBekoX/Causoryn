package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class A { @GetMapping("/a") public String go() { return ""; } }
