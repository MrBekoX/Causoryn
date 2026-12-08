<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\PhotoController;

Route::prefix('gallery')->group(function () {
    Route::resource('photos.comments', PhotoController::class)->shallow();
});
