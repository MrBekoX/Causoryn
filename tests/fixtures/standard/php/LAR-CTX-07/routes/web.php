<?php

namespace One {
    use Illuminate\Support\Facades\Route;
    Route::get('/one', [HomeController::class, 'index']);
}

namespace Two {
    use Illuminate\Support\Facades\Route;
    Route::get('/two', [HomeController::class, 'index']);
}
