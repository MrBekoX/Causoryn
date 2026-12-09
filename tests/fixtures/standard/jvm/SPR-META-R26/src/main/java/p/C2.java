package p;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;
import org.springframework.web.bind.annotation.*;

@Target({ElementType.METHOD, ElementType.TYPE, ElementType.ANNOTATION_TYPE})
@Retention(RetentionPolicy.RUNTIME)
@C1("/mid")
public @interface C2 {
  @AliasFor(annotation = C1.class, attribute = "value") String[] value() default {"/d2"};
}
